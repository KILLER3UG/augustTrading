/**
 * profileDirectory — profile validation, safe agent profile creation/setup,
 * and cross-profile live trading/memory summaries so the trader (and agents)
 * can configure and compare Codex, Gemini, Claude, and personal profiles.
 *
 * ANTI-REWARD-HACKING:
 * - Creating or setting up a profile NEVER resets, deletes, or edits an
 *   existing profile's paper account, equity, risk caps, or closed trades.
 * - Profile count is bounded (`MAX_AGENT_PROFILES = 20`).
 * - Reserved names (`__global__`, `global`, `all`, `default`, `system`) are rejected.
 * - Profile bio/instructions pass `filterMemoryWrite` (no secrets or safeguard overrides).
 */

import type { AgentProfileMeta, CustomInstruction } from '../../types/user';
import { getAllUsernames, getUserProfile, saveUserProfile } from './dbService';
import { getActiveUsername } from '../../utils/activeUser';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { filterMemoryWrite } from '../../utils/memoryWriteFilters';
import { getPaperAccount, paperAccountSnapshot, updatePaperConfigForUser } from '../paper/PaperBrokerService';
import { readSignals } from '../signals/signalLedger';
import { addScopedMemory } from '../learning/sharedMemory/changeMemories';
import { readGlobalMemories, readProfileMemoriesAny, syncExtMemoriesToActiveNotebook } from '../learning/sharedMemory/readMemories';
import { isMemoryWriteAllowed } from '../learning/memorySwitch';

export const MAX_AGENT_PROFILES = 20;
const RESERVED_PROFILES = new Set(['__global__', 'global', 'all', 'default', 'system']);
const VALID_PROFILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,31}$/;
const AGENT_INSTRUCTION_ID = 'agent-profile-instructions';

let profileCreateChain: Promise<unknown> = Promise.resolve();
const withProfileCreateLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = profileCreateChain.then(fn, fn);
    profileCreateChain = next.then(() => undefined, () => undefined);
    return next;
};

export interface ProfileQuickItem {
    username: string;
    isActive: boolean;
    openPositionsCount: number;
}

export interface ProfilePositionBrief {
    id: string;
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number;
    takeProfits: number[];
    leverage: number;
    riskUsd: number;
    strategy: string;
}

export interface ProfileSummary {
    username: string;
    isActive: boolean;
    bio?: string;
    tradingStyle?: string;
    preferredPairs?: string[];
    preferredTimeframes?: string[];
    paperEnabled: boolean;
    equityUsd: number;
    freeMarginUsd: number;
    unrealizedPnlUsd: number;
    realizedPnlTodayUsd: number;
    dailyDrawdownPct: number;
    killSwitchActive: boolean;
    openPositions: ProfilePositionBrief[];
    pendingOrdersCount: number;
    closedTradesCount: number;
    openSignalsCount: number;
    resolvedSignalsCount: number;
    memoryCount: number;
}

export interface AgentProfileSetupInput {
    name: string;
    bio?: string;
    tradingStyle?: string;
    instructions?: string;
    frameworks?: string[];
    preferredPairs?: string[];
    preferredTimeframes?: string[];
    enablePaper?: boolean;
    configuredBy?: string;
}

export const normalizeProfileName = (
    raw: unknown,
): { ok: true; name: string } | { ok: false; error: string } => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length < 2) return { ok: false, error: 'profile name must be at least 2 characters' };
    if (trimmed.length > 32) return { ok: false, error: 'profile name must be at most 32 characters' };
    if (!VALID_PROFILE_RE.test(trimmed)) {
        return { ok: false, error: 'profile name may contain only letters, numbers, spaces, ".", "_", or "-" and must start with a letter or digit' };
    }
    if (RESERVED_PROFILES.has(trimmed.toLowerCase())) {
        return { ok: false, error: `"${trimmed}" is a reserved name and cannot be used as a profile` };
    }
    return { ok: true, name: trimmed };
};

export const profileExists = async (username: string): Promise<boolean> => {
    const names = await getAllUsernames();
    return names.some(n => n.toLowerCase() === username.toLowerCase());
};

export const resolveExistingProfileName = async (rawName: string): Promise<string | null> => {
    const check = normalizeProfileName(rawName);
    if (!check.ok) return null;
    const names = await getAllUsernames();
    return names.find(n => n.toLowerCase() === check.name.toLowerCase()) ?? null;
};

const cleanList = (arr: unknown, max: number, maxLen: number, upper = false): string[] | undefined => {
    if (!Array.isArray(arr)) return undefined;
    const cleaned = arr
        .map(v => String(v ?? '').trim().slice(0, maxLen))
        .filter(Boolean)
        .map(v => (upper ? v.toUpperCase() : v));
    return Array.from(new Set(cleaned)).slice(0, max);
};

/**
 * Create a new profile (or return the existing one untouched). Never resets or
 * alters equity/caps of an existing profile.
 */
export const ensureAgentProfile = async (
    rawName: string,
    opts: { enablePaper?: boolean; configuredBy?: string } = {},
): Promise<{ ok: true; username: string; created: boolean; paperEnabled: boolean } | { ok: false; error: string }> => {
    const check = normalizeProfileName(rawName);
    if (!check.ok) return check;
    const username = check.name;

    return withProfileCreateLock(async () => {
        const existing = await getAllUsernames();
        const match = existing.find(u => u.toLowerCase() === username.toLowerCase());
        if (match) {
            const acct = await getPaperAccount(match);
            return { ok: true, username: match, created: false, paperEnabled: acct.config.enabled };
        }
        if (existing.length >= MAX_AGENT_PROFILES) {
            return { ok: false, error: `profile limit reached (${MAX_AGENT_PROFILES}); delete an unused profile in Settings first` };
        }

        const nowIso = new Date().toISOString();
        const existingProfile = await getUserProfile(username);
        if (!existingProfile) {
            await saveUserProfile(username, {
                conversations: [],
                tradeLog: [],
                tradeSummaries: [],
                finalTradeSummary: null,
                ...(opts.configuredBy ? { agentProfile: { configuredBy: opts.configuredBy, configuredAt: nowIso } } : {}),
                updatedAt: nowIso,
            });
        }
        if (opts.enablePaper !== false) {
            await updatePaperConfigForUser({ enabled: true }, username);
        }
        const acct = await getPaperAccount(username);
        return { ok: true, username, created: true, paperEnabled: acct.config.enabled };
    });
};

/**
 * Create (if missing) and personalize an agent's own profile: bio, trading style,
 * custom instructions, frameworks, preferred pairs/timeframes, and a private setup
 * memory note. Never touches paper equity, risk caps, or closed trades.
 */
export const setupAgentProfile = async (
    input: AgentProfileSetupInput,
): Promise<{
    ok: true;
    username: string;
    created: boolean;
    paperEnabled: boolean;
    agentProfile: AgentProfileMeta;
    instructionsSaved: boolean;
    memorySeeded: boolean;
} | { ok: false; error: string }> => {
    const check = normalizeProfileName(input.name);
    if (!check.ok) return check;

    const bio = typeof input.bio === 'string' ? input.bio.trim().slice(0, 180) : undefined;
    const tradingStyle = typeof input.tradingStyle === 'string' ? input.tradingStyle.trim().slice(0, 120) : undefined;
    const instructions = typeof input.instructions === 'string' ? input.instructions.trim().slice(0, 2000) : undefined;
    const frameworks = cleanList(input.frameworks, 8, 40);
    const preferredPairs = cleanList(input.preferredPairs, 12, 20, true);
    const preferredTimeframes = cleanList(input.preferredTimeframes, 6, 12);

    const textToCheck = [
        bio,
        tradingStyle,
        instructions,
        ...(frameworks ?? []),
        ...(preferredPairs ?? []),
        ...(preferredTimeframes ?? []),
    ].filter(Boolean).join('\n');
    if (textToCheck) {
        const verdict = filterMemoryWrite(textToCheck);
        if (verdict.refused) return { ok: false, error: verdict.refused };
        if (verdict.sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
            return { ok: false, error: 'profile text contains sensitive-category content while sensitive memory is off' };
        }
    }

    return withProfileCreateLock(async () => {
        const existing = await getAllUsernames();
        const match = existing.find(u => u.toLowerCase() === check.name.toLowerCase());
        const username = match ?? check.name;
        const created = !match;
        if (created && existing.length >= MAX_AGENT_PROFILES) {
            return { ok: false, error: `profile limit reached (${MAX_AGENT_PROFILES}); delete an unused profile in Settings first` };
        }

        const nowIso = new Date().toISOString();
        const stored = await getUserProfile(username);
        const owner = input.configuredBy || 'agent';
        // Ownership guard: never let an agent modify a human-owned profile or
        // overwrite another agent's profile.
        if (!created) {
            const existingOwner = stored?.agentProfile?.configuredBy;
            if (!existingOwner) {
                return { ok: false, error: `profile "${username}" is a human-owned profile and cannot be modified by profile_setup — create your own agent profile with a distinct name` };
            }
            if (existingOwner !== owner) {
                return { ok: false, error: `profile "${username}" is owned by "${existingOwner}" and cannot be overwritten by "${owner}"` };
            }
        }

        const prevMeta: AgentProfileMeta = stored?.agentProfile ?? {};
        const nextMeta: AgentProfileMeta = {
            ...prevMeta,
            ...(bio !== undefined ? { bio } : {}),
            ...(tradingStyle !== undefined ? { tradingStyle } : {}),
            ...(preferredPairs !== undefined ? { preferredPairs } : {}),
            ...(preferredTimeframes !== undefined ? { preferredTimeframes } : {}),
            configuredBy: owner,
            configuredAt: nowIso,
        };

        const activeUi = (getActiveUsername() || '').toLowerCase();
        const isActiveInUi = username.toLowerCase() === activeUi;
        const prevSettings = stored?.settings ?? { activeFrameworks: [] };
        const prevGeneral = prevSettings.customInstructions?.general ?? [];
        const nextGeneral: CustomInstruction[] = instructions !== undefined
            ? [
                ...prevGeneral.filter(ci => ci.id !== AGENT_INSTRUCTION_ID),
                ...(instructions ? [{ id: AGENT_INSTRUCTION_ID, title: `${username} Desk Rules`, content: instructions, isActive: true }] : []),
            ]
            : prevGeneral;
        // If this agent profile is currently loaded in the UI, leave `settings`
        // untouched so React autosave (`useProfilePersistence`) cannot race or
        // clobber it; `agentProfile` and private memory still persist cleanly.
        const shouldSaveSettings = !isActiveInUi && (frameworks !== undefined || instructions !== undefined);

        await saveUserProfile(username, {
            ...(stored ? {} : { conversations: [], tradeLog: [], tradeSummaries: [], finalTradeSummary: null }),
            agentProfile: nextMeta,
            ...(shouldSaveSettings ? {
                settings: {
                    ...prevSettings,
                    ...(frameworks !== undefined ? { activeFrameworks: frameworks } : {}),
                    ...(instructions !== undefined ? { customInstructions: { general: nextGeneral } } : {}),
                },
            } : {}),
            updatedAt: nowIso,
        });

        if (created && input.enablePaper !== false) {
            await updatePaperConfigForUser({ enabled: true }, username);
        }
        const acct = await getPaperAccount(username);

        let memorySeeded = false;
        const effectiveFrameworks = frameworks ?? prevSettings.activeFrameworks;
        const summaryLines = [
            nextMeta.bio ? `Bio: ${nextMeta.bio}` : '',
            nextMeta.tradingStyle ? `Style: ${nextMeta.tradingStyle}` : '',
            nextMeta.preferredPairs?.length ? `Preferred pairs: ${nextMeta.preferredPairs.join(', ')}` : '',
            nextMeta.preferredTimeframes?.length ? `Preferred timeframes: ${nextMeta.preferredTimeframes.join(', ')}` : '',
            effectiveFrameworks?.length ? `Frameworks: ${effectiveFrameworks.join(', ')}` : '',
            instructions ? `Desk rules: ${instructions}` : '',
        ].filter(Boolean);

        if (summaryLines.length > 0 && await isMemoryWriteAllowed(username)) {
            const existingMem = (await readProfileMemoriesAny(username)).find(m => m.slug === 'agent-profile-setup');
            const memRes = await addScopedMemory({ scope: 'profile', profile: username }, {
                slug: 'agent-profile-setup',
                title: `${username} Profile Setup`,
                kind: 'project',
                section: 'Trading',
                description: `Self-configured trading desk identity and focus for profile "${username}"`,
                body: summaryLines.join('\n'),
                ...(existingMem ? { ifVersion: existingMem.version ?? 1 } : {}),
                sourceSession: owner,
            });
            memorySeeded = memRes.ok;
            if (memRes.ok) await syncExtMemoriesToActiveNotebook(username);
        }

        return {
            ok: true,
            username,
            created,
            paperEnabled: acct.config.enabled,
            agentProfile: nextMeta,
            instructionsSaved: shouldSaveSettings && instructions !== undefined,
            memorySeeded,
        };
    });
};

/** Fast local-only profile list (zero network calls) for the bottom-left quick switcher. */
export const listProfilesQuick = async (): Promise<ProfileQuickItem[]> => {
    const active = getActiveUsername() || null;
    const names = await getAllUsernames();
    const ordered = active && !names.includes(active) ? [active, ...names] : names;
    return Promise.all(ordered.map(async username => {
        const acct = await getPaperAccount(username);
        return { username, isActive: username === active, openPositionsCount: acct.positions.length };
    }));
};

/** Live snapshot of all profiles for UI switcher/compare modal and agent `profile_list`. */
export const listProfilesWithSummary = async (): Promise<{
    activeProfile: string | null;
    globalMemoryCount: number;
    profiles: ProfileSummary[];
}> => {
    const active = getActiveUsername() || null;
    const names = await getAllUsernames();
    const ordered = active && !names.includes(active) ? [active, ...names] : names;
    const globalCount = (await readGlobalMemories()).length;

    const settled = await Promise.allSettled(ordered.map(async (username): Promise<ProfileSummary> => {
        const [snap, account, stored, memories] = await Promise.all([
            paperAccountSnapshot(username),
            getPaperAccount(username),
            getUserProfile(username).catch(() => null),
            readProfileMemoriesAny(username).catch(() => []),
        ]);
        const signals = readSignals(username);
        const openSignalsCount = signals.filter(s => !s.resolution).length;
        const resolvedSignalsCount = signals.length - openSignalsCount;
        const openPositions: ProfilePositionBrief[] = snap.openPositions.map(p => ({
            id: p.id, symbol: p.symbol, side: p.side, entryPrice: p.entryPrice,
            stopLoss: p.stopLoss, takeProfits: [...p.takeProfits], leverage: p.leverage,
            riskUsd: p.riskUsd, strategy: p.notes?.strategy ?? 'Unlabelled',
        }));
        const meta = stored?.agentProfile;
        return {
            username,
            isActive: username === active,
            ...(meta?.bio ? { bio: meta.bio } : {}),
            ...(meta?.tradingStyle ? { tradingStyle: meta.tradingStyle } : {}),
            ...(meta?.preferredPairs?.length ? { preferredPairs: meta.preferredPairs } : {}),
            ...(meta?.preferredTimeframes?.length ? { preferredTimeframes: meta.preferredTimeframes } : {}),
            paperEnabled: snap.enabled,
            equityUsd: snap.equity,
            freeMarginUsd: snap.freeMargin,
            unrealizedPnlUsd: snap.unrealizedPnl,
            realizedPnlTodayUsd: snap.realizedPnlToday,
            dailyDrawdownPct: snap.dailyDrawdownPct,
            killSwitchActive: snap.killSwitchActive,
            openPositions,
            pendingOrdersCount: snap.pendingOrders.length,
            closedTradesCount: account.closedTrades.length,
            openSignalsCount,
            resolvedSignalsCount,
            memoryCount: memories.length,
        };
    }));
    const profiles = settled
        .filter((r): r is PromiseFulfilledResult<ProfileSummary> => r.status === 'fulfilled')
        .map(r => r.value);

    return { activeProfile: active, globalMemoryCount: globalCount, profiles };
};
