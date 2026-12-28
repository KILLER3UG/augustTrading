/**
 * Whether August may call a model in the background, and which one. It holds the Auto or Paused choice, the hourly
 * limit, the pause after a failed call and the numbers the activity drawer shows.
 *
 * The drawer loads with the app, so this file must not import the background jobs themselves.
 */

import type { ProviderConfig, ReasoningEffort } from '../../types/provider';
import { getActiveUsername } from '../../utils/activeUser';
import { createEmitter } from '../../utils/emitter';
import { activeModelPair } from '../infrastructure/ActiveModelConfig';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { getReadyProviders, loadProviderConfigs } from '../infrastructure/ProviderConfigService';

export const MAX_BACKGROUND_CALLS_PER_HOUR = 24;
const HOUR_MS = 60 * 60 * 1000;
const MAX_STORED_CALLS = 200;
/** The wait after a failed call doubles each time, up to the maximum. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const BACKOFF_MAX_STAGE = 6;

export type AutonomyMode = 'autonomous' | 'paused';

/** The kind of background work a model is asked for. */
export type AutonomyRole = 'sentinel' | 'compaction' | 'maintenance' | 'adversary';

/** A seat is a model choice, written `providerId::modelId`. */
export interface AutonomySettings {
    mode: AutonomyMode;
    seat?: string;
    /** A seat for one role, used before `seat`. */
    seats?: Partial<Record<AutonomyRole, string>>;
}

export interface AutonomySnapshot {
    mode: AutonomyMode;
    seat?: string;
    roleSeats: Partial<Record<AutonomyRole, string>>;
    callsLastHour: number;
    /** No model is called before this time (epoch ms). */
    backoffUntil: number | null;
    lastMaintenanceAt: number | null;
}

const userKey = (username: string): string => (username || 'default').trim() || 'default';

// ── What the drawer shows ────────────────────────────────────────────────────

const autonomyChanges = createEmitter({ isolateErrors: false });
export const subscribeAutonomy = autonomyChanges.subscribe;

/** Kept until something changes, because React renders forever when it gets a new object on every read. */
let snapshotCache: AutonomySnapshot | null = null;
const emit = (): void => {
    snapshotCache = null;
    autonomyChanges.emit();
};

export const getAutonomySnapshot = (username: string = getActiveUsername()): AutonomySnapshot => {
    if (snapshotCache) return snapshotCache;
    const user = userKey(username);
    const settings: AutonomySettings = settingsCache[user] ?? { mode: 'autonomous' };
    snapshotCache = {
        mode: settings.mode,
        ...(settings.seat ? { seat: settings.seat } : {}),
        roleSeats: settings.seats ?? {},
        callsLastHour: callsLastHour(user),
        backoffUntil: backoffUntil > Date.now() ? backoffUntil : null,
        lastMaintenanceAt: maintenanceStamps[user] ?? null,
    };
    return snapshotCache;
};

let maintenanceStamps: Record<string, number> = {};
export const setMaintenanceStamp = (user: string, at: number): void => {
    maintenanceStamps = { ...maintenanceStamps, [user]: at };
};

// ── Settings ─────────────────────────────────────────────────────────────────

const settingsKey = (user: string): string => `autonomy_settings_v1_${user}`;
const settingsCache: Record<string, AutonomySettings> = {};

const loadSettings = async (user: string): Promise<AutonomySettings> => {
    try {
        const raw = await getPreferenceObject<AutonomySettings>(settingsKey(user));
        return {
            mode: raw?.mode === 'paused' ? 'paused' : 'autonomous',
            ...(typeof raw?.seat === 'string' && raw.seat ? { seat: raw.seat } : {}),
        };
    } catch {
        return { mode: 'autonomous' };
    }
};

const readSettings = async (username: string): Promise<AutonomySettings> => {
    const user = userKey(username);
    return settingsCache[user] ??= await loadSettings(user);
};

const writeSettings = async (username: string, settings: AutonomySettings): Promise<void> => {
    const user = userKey(username);
    settingsCache[user] = settings;
    try {
        await setPreferenceObject(settingsKey(user), settings);
    } catch { /* it still applies until the app restarts */ }
    emit();
};

/** Loads a profile's settings when it opens, because `getAutonomyMode` and the drawer cannot wait for them. */
export const initAutonomy = async (username: string = getActiveUsername()): Promise<void> => {
    await readSettings(username);
    emit();
};

/** Reads the saved settings again, after a restore has replaced them. */
export const reloadAutonomy = async (): Promise<void> => {
    for (const user of Object.keys(settingsCache)) settingsCache[user] = await loadSettings(user);
    emit();
};

export const getAutonomyMode = (username: string = getActiveUsername()): AutonomyMode =>
    settingsCache[userKey(username)]?.mode ?? 'autonomous';

export const setAutonomyMode = async (mode: AutonomyMode, username: string = getActiveUsername()): Promise<void> =>
    writeSettings(username, { ...await readSettings(username), mode });

export const setAutonomySeat = async (seat: string | undefined, username: string = getActiveUsername()): Promise<void> =>
    writeSettings(username, { ...await readSettings(username), ...(seat ? { seat } : {}) });

export const setAutonomyRoleSeat = async (
    role: AutonomyRole,
    seat: string | undefined,
    username: string = getActiveUsername(),
): Promise<void> => {
    const settings = await readSettings(username);
    const seats = { ...settings.seats };
    if (seat) seats[role] = seat;
    else delete seats[role];
    await writeSettings(username, { ...settings, seats });
};

// ── Hourly limit and the pause after a failure ───────────────────────────────

/** When background calls were made, by user (epoch ms). */
let callTimes: Record<string, number[]> = {};
let backoffUntil = 0;
let backoffStage = 0;

const callsKey = (user: string): string => `autonomy_calls_v1_${user}`;

const loadCalls = async (user: string): Promise<void> => {
    if (callTimes[user]) return;
    try {
        const raw = await getPreferenceObject<{ calls?: number[] }>(callsKey(user));
        callTimes[user] = Array.isArray(raw?.calls) ? raw.calls : [];
    } catch {
        callTimes[user] = [];
    }
};

const callsLastHour = (user: string, now = Date.now()): number =>
    (callTimes[user] ?? []).filter(t => now - t < HOUR_MS).length;

/** Counts one background call toward the hourly limit. */
export const recordCall = async (username: string = getActiveUsername(), now = Date.now()): Promise<void> => {
    const user = userKey(username);
    await loadCalls(user);
    callTimes[user] = [...callTimes[user], now].slice(-MAX_STORED_CALLS);
    try {
        await setPreferenceObject(callsKey(user), { calls: callTimes[user] });
    } catch { /* it still counts until the app restarts */ }
    emit();
};

export const noteProviderError = (): void => {
    backoffStage = Math.min(backoffStage + 1, BACKOFF_MAX_STAGE);
    backoffUntil = Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** backoffStage, BACKOFF_MAX_MS);
    emit();
};

export const noteProviderSuccess = (): void => {
    backoffStage = 0;
    backoffUntil = 0;
};

/** Why no background call may be made now, or null when one may. Every background job must ask this first. */
export const backgroundCallRefusal = async (
    username: string = getActiveUsername(),
    now = Date.now(),
): Promise<string | null> => {
    if ((await readSettings(username)).mode === 'paused') return 'paused';
    if (backoffUntil > now) return `backoff_${Math.ceil((backoffUntil - now) / 1000)}s`;
    const user = userKey(username);
    await loadCalls(user);
    return callsLastHour(user, now) >= MAX_BACKGROUND_CALLS_PER_HOUR ? 'budget_exhausted' : null;
};

// ── Which model answers ──────────────────────────────────────────────────────

export interface BackgroundSeat {
    config: ProviderConfig;
    complete: (
        prompt: string,
        system?: string,
        options?: { maxTokens?: number; temperature?: number; reasoningEffort?: ReasoningEffort },
    ) => Promise<string>;
}

/** The provider set to the model that `seat` names, or undefined when it is not ready. */
const findSeat = (ready: ProviderConfig[], seat: string): ProviderConfig | undefined => {
    const [providerId, ...modelParts] = seat.split('::');
    const modelId = modelParts.join('::');
    const found = ready.find(c => c.id === providerId && (!modelId || c.selectedModel === modelId || c.models.includes(modelId)));
    return found && modelId && found.selectedModel !== modelId ? { ...found, selectedModel: modelId } : found;
};

/**
 * The model for background work: the one picked in the message box, and otherwise the first provider that is ready.
 * Older installs may have a saved seat, which counts only when nothing is picked. Null when no provider is ready.
 */
export const resolveBackgroundSeat = async (
    username: string = getActiveUsername(),
    role?: AutonomyRole,
): Promise<BackgroundSeat | null> => {
    try {
        const { getQuickResponse } = await import('../providers/GenericProviderService');
        const ready = getReadyProviders(await loadProviderConfigs());
        const settings = await readSettings(username);
        const roleSeat = role ? settings.seats?.[role] : undefined;
        const wanted = activeModelPair() || (roleSeat ?? settings.seat);
        const config = (wanted ? findSeat(ready, wanted) : undefined) ?? ready[0];
        if (!config) return null;
        return {
            config,
            complete: (prompt, system, options) => getQuickResponse(config, prompt, system, {
                maxTokens: options?.maxTokens ?? 700,
                temperature: options?.temperature ?? 0.2,
                ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            }),
        };
    } catch {
        return null;
    }
};

// ── Tests ────────────────────────────────────────────────────────────────────

/** Uses up one user's hourly limit. */
export const __forceBudgetForTests = (username: string = getActiveUsername()): void => {
    const now = Date.now();
    callTimes[userKey(username)] = Array.from({ length: MAX_BACKGROUND_CALLS_PER_HOUR }, (_, i) => now - i * 1000);
};

export const __resetAutonomySettingsForTests = (): void => {
    maintenanceStamps = {};
    callTimes = {};
    backoffUntil = 0;
    backoffStage = 0;
};
