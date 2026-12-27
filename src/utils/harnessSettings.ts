import {
    DEFAULT_SESSION_GUARD,
    FTMO_SESSION_GUARD,
    SessionGuardConfig,
} from '../services/validation/SessionGuardService';
import { createEmitter } from './emitter';
import type { OutcomeSettlement } from './outcomeSettlement';
import type { SelfModMode } from '../schemas/selfChange';
import {
    normalizePreTradeHooksSettings,
    type PreTradeHooksSettings,
} from '../services/paper/preTradeHooksCore';

export const RISK_CONSTITUTION_MAX_CHARS = 1200;

/** How much of the tool work a chat shows. Ctrl+O or the button in the header switches it. */
export type TranscriptViewMode = 'calm' | 'normal' | 'audit';

export const cycleTranscriptViewMode = (mode: TranscriptViewMode): TranscriptViewMode => {
    if (mode === 'normal') return 'audit';
    if (mode === 'audit') return 'calm';
    return 'normal';
};

export interface HarnessSettings {
    equityUsd: number;
    riskPercent: number;
    /**
     * A fixed amount to risk per trade. 0 means not set, and then the amount is `riskPercent` of `equityUsd`. The
     * leverage limit applies whenever equity is set.
     */
    riskAmountUsd: number;
    /** For new trades. Saved trades keep the leverage they were stored with. */
    defaultLeverage: number;
    /**
     * A plan is refused when it is expected to make this much or less, in R after costs. 0 refuses only plans that make
     * nothing.
     */
    minEdgeR: number;
    /** Lets the analysts look things up before they write. */
    deskToolsEnabled: boolean;
    /**
     * `default` allows 2% loss, 2 trades and 2 losses in a row, then 4 hours of pause. `ftmo` allows 3% and 3 trades.
     * Single values below replace the preset's.
     */
    guardPreset?: 'default' | 'ftmo';
    guardDailyLossPct?: number;
    guardMaxTradesPerDay?: number;
    guardPostLossCooldownMin?: number;
    /** Losses in a row before a pause. 0 turns it off. */
    guardStreakPause?: number;
    /**
     * The trader's own rules, sent word for word with every chat. Only the trader can write them, in Settings. The
     * length is limited.
     */
    riskConstitution?: string;
    /** `fast` makes the model think one step less on every task. It doesn't change what August does. */
    responseEffort: 'fast' | 'quality';
    /** Whether facts about health, money or identity may be saved. Off unless the trader turns it on. */
    sensitiveMemoryEnabled: boolean;
    /**
     * When the autopilot sees that a trade ended: save it after 15 seconds to undo, only ask, or only show it. Rules
     * for a single coin come first.
     */
    outcomeSettlement: OutcomeSettlement;
        /**
         * What an agent may change about August while it works. `off`: nothing. `config`: settings that go back by
         * themselves after a while. `shadow`: also its own instructions.
         * Off by default. No tool can write this setting, so an agent can't allow itself more.
         */
    selfModificationMode: SelfModMode;
    /** After a turn, August may save what it learned as a memory or a trial skill. Everything can be undone. */
    backgroundReviewEnabled: boolean;
    /** Tidies the memory files after 24 hours and 5 new chats, or when asked. */
    memoryDreamEnabled: boolean;
    /** Folds the finished steps of a turn into one line. */
    autoFoldTools: boolean;
    /** `calm` hides the tools, `normal` folds them, `audit` shows all. */
    transcriptViewMode: TranscriptViewMode;
    /** What Enter does while an answer is still being written: change this turn, or wait for the next. */
    sendWhileRunning: 'steer' | 'queue';
    /** Checks before a paper order opens. */
    preTradeHooks: PreTradeHooksSettings;
    /**
     * Lets the desk check a setup against the K2-CSMF signals of a connected Agentic-Trading server. Off by default. A
     * signal never stops or places a trade, and no tool can write this setting.
     */
    quantEngineEnabled: boolean;
    /** From Windows when August is not in front, else inside August. */
    alertBanners: boolean;
    alertSound: boolean;
}

const KEY = 'harness_settings_v1';

const read = (): Partial<HarnessSettings> => {
    try {
        const raw = localStorage.getItem(KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Partial<HarnessSettings>;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

// `useSyncExternalStore` needs the same object as long as nothing changed.
let cachedRawSnapshot: string | null | undefined = undefined;
let cachedSettingsSnapshot: HarnessSettings | null = null;

export const getHarnessSettings = (): HarnessSettings => {
    let raw: string | null;
    try {
        raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    } catch {
        raw = null;
    }
    if (cachedSettingsSnapshot && raw === cachedRawSnapshot) {
        return cachedSettingsSnapshot;
    }
    const stored = raw ? read() : {};
    const snapshot: HarnessSettings = {
        // 0 means not set. Sizing and the session guard then refuse, because a made-up account would give numbers that
        // look real.
        equityUsd: typeof stored.equityUsd === 'number' && stored.equityUsd > 0 ? stored.equityUsd : 0,
        riskPercent: typeof stored.riskPercent === 'number' && stored.riskPercent > 0
            ? Math.min(10, Math.max(0.1, stored.riskPercent))
            : 1,
        // The limit catches typing errors.
        riskAmountUsd: typeof stored.riskAmountUsd === 'number' && Number.isFinite(stored.riskAmountUsd) && stored.riskAmountUsd > 0
            ? Math.min(100_000, stored.riskAmountUsd)
            : 0,
        defaultLeverage: typeof stored.defaultLeverage === 'number' && Number.isFinite(stored.defaultLeverage)
            ? Math.min(125, Math.max(1, Math.round(stored.defaultLeverage)))
            : 10,
        minEdgeR: typeof stored.minEdgeR === 'number' && Number.isFinite(stored.minEdgeR)
            ? Math.min(5, Math.max(-5, stored.minEdgeR))
            : 0,
        deskToolsEnabled: stored.deskToolsEnabled !== false,
        guardPreset: stored.guardPreset === 'ftmo' ? 'ftmo' : stored.guardPreset === 'default' ? 'default' : undefined,
        guardDailyLossPct: typeof stored.guardDailyLossPct === 'number' && stored.guardDailyLossPct > 0 ? stored.guardDailyLossPct : undefined,
        guardMaxTradesPerDay: typeof stored.guardMaxTradesPerDay === 'number' && stored.guardMaxTradesPerDay >= 1 ? stored.guardMaxTradesPerDay : undefined,
        guardPostLossCooldownMin: typeof stored.guardPostLossCooldownMin === 'number' && stored.guardPostLossCooldownMin >= 0 ? stored.guardPostLossCooldownMin : undefined,
        guardStreakPause: typeof stored.guardStreakPause === 'number' && stored.guardStreakPause >= 0 && stored.guardStreakPause <= 20
            ? Math.floor(stored.guardStreakPause) : undefined,
        responseEffort: stored.responseEffort === 'fast' ? 'fast' : 'quality',
        // Off unless it was turned on.
        sensitiveMemoryEnabled: stored.sensitiveMemoryEnabled === true,
        // By default an ended trade is only shown. The trader first sees how often the detector is right.
        outcomeSettlement: stored.outcomeSettlement === 'automatic' || stored.outcomeSettlement === 'confirm'
            ? stored.outcomeSettlement
            : 'shadow',
        // A missing, unknown or `shadow` value counts as off.
        selfModificationMode: stored.selfModificationMode === 'config'
            ? stored.selfModificationMode
            : 'off',
        // On unless they were turned off.
        backgroundReviewEnabled: stored.backgroundReviewEnabled !== false,
        memoryDreamEnabled: stored.memoryDreamEnabled !== false,
        autoFoldTools: stored.autoFoldTools !== false,
        transcriptViewMode: stored.transcriptViewMode === 'calm' || stored.transcriptViewMode === 'audit'
            ? stored.transcriptViewMode
            : 'normal',
        sendWhileRunning: stored.sendWhileRunning === 'queue' ? 'queue' : 'steer',
        preTradeHooks: normalizePreTradeHooksSettings(stored.preTradeHooks),
        // Off unless it was turned on: the signals have shown little advantage so far.
        quantEngineEnabled: stored.quantEngineEnabled === true,
        alertBanners: stored.alertBanners !== false,
        alertSound: stored.alertSound !== false,
        riskConstitution: typeof stored.riskConstitution === 'string'
            ? stored.riskConstitution.slice(0, 1200)
            : undefined,
    };
    cachedRawSnapshot = raw;
    cachedSettingsSnapshot = snapshot;
    return snapshot;
};

export const saveHarnessSettings = (next: Partial<HarnessSettings>): HarnessSettings => {
    const current = getHarnessSettings();
    const merged: HarnessSettings = {
        ...current,
        ...next,
        preTradeHooks: next.preTradeHooks
            ? normalizePreTradeHooksSettings({ ...current.preTradeHooks, ...next.preTradeHooks })
            : current.preTradeHooks,
    };
    try {
        localStorage.setItem(KEY, JSON.stringify(merged));
    } catch {
        // Storage is full or blocked.
    }
    // Read again, so that the limits above apply to the new values too.
    cachedRawSnapshot = undefined;
    cachedSettingsSnapshot = null;
    const normalized = getHarnessSettings();
    settingsChanges.emit(normalized);
    return normalized;
};

/** A listener that is added during a change hears that change too. */
const settingsChanges = createEmitter<HarnessSettings>({ snapshot: false });

export const subscribeHarnessSettings = settingsChanges.subscribe;

/** The preset with the trader's own values on top, inside sane limits. */
export const getSessionGuardConfig = (): SessionGuardConfig => {
    const s = getHarnessSettings();
    const base = s.guardPreset === 'ftmo' ? FTMO_SESSION_GUARD : DEFAULT_SESSION_GUARD;
    const pct = typeof s.guardDailyLossPct === 'number' && s.guardDailyLossPct > 0 && s.guardDailyLossPct <= 25
        ? s.guardDailyLossPct : base.dailyLossLimitPct * 100;
    const cap = typeof s.guardMaxTradesPerDay === 'number' && s.guardMaxTradesPerDay >= 1 && s.guardMaxTradesPerDay <= 20
        ? Math.floor(s.guardMaxTradesPerDay) : base.maxTradesPerDay;
    const cool = typeof s.guardPostLossCooldownMin === 'number' && s.guardPostLossCooldownMin >= 0 && s.guardPostLossCooldownMin <= 1440
        ? Math.floor(s.guardPostLossCooldownMin) : base.postLossCooldownMin;
    return {
        dailyLossLimitPct: pct / 100,
        maxTradesPerDay: cap,
        // 0 turns it off.
        lossStreakPause: typeof s.guardStreakPause === 'number' && s.guardStreakPause >= 0 && s.guardStreakPause <= 20
            ? Math.floor(s.guardStreakPause) : base.lossStreakPause,
        postLossCooldownMin: cool,
        tradeRiskPercent: s.riskPercent,
    };
};

