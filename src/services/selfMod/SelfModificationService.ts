/**
 * The rules for a model that changes August itself. It can change a few settings, which end by themselves after a
 * while, and a prompt, which stays until someone takes it back. Every change is written down with the value from
 * before, and the trader can undo it. Risk, sizes, limits and the closing of trades can't be changed here. Older rows
 * can still have the states `shadow` and `promoted`; nothing sets them any more, but they can be undone.
 */

import {
    getHarnessSettings, saveHarnessSettings, type HarnessSettings,
} from '../../utils/harnessSettings';
import { getActiveUsername } from '../../utils/activeUser';
import { resetPromptOverride, savePromptOverride, validatePromptOverride } from '../infrastructure/PromptOverrideService';
import { PROMPT_REGISTRY } from '../../constants/promptRegistry';
import {
    getSelfChange, listSelfChanges, liveSelfChanges, patchSelfChange, writeSelfChange,
} from './SelfChangeLedger';
import { SelfChangeSchema, type SelfChange, type SelfChangeActor, type SelfModMode } from '../../schemas/selfChange';

/** How long a config-tier change stays in force before it reverts itself. */
export const SELF_CHANGE_WINDOW_MS = 24 * 3600_000;
/**
 * The same thing can't be changed again within this time, so that the model doesn't chase a result by switching back
 * and forth.
 */
export const SELF_CHANGE_COOLDOWN_MS = 6 * 3600_000;
/** Simultaneous in-force config changes, all tiers included. */
export const MAX_LIVE_SELF_CHANGES = 8;
/** Only for the text of older rows. */
export const SHADOW_MIN_TRADES_PER_SIDE = 5;
export const SHADOW_MIN_WINRATE_GAP_PP = 8;

export type SelfModResult<T = SelfChange> =
    | { ok: true; change: T; note?: string }
    | { ok: false; error: string };

const nowIso = (): string => new Date().toISOString();

const newId = (tier: SelfChange['tier'], target: string): string => {
    const clean = target.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
    for (let i = 0; i < 20; i += 1) {
        const candidate = `${tier}-${clean || 'target'}-${Date.now().toString(36)}${i ? `-${i}` : ''}`.slice(0, 60);
        if (!getSelfChange(candidate)) return candidate;
    }
    return `${tier}-${clean}-${Date.now().toString(36)}-x`.slice(0, 60);
};

/** What may be changed */

type KnobDecode =
    | { ok: true; stored: string; apply: (username: string) => void }
    | { ok: false; refusal: string };

interface KnobDef {
    label: string;
    read: () => string;
    /** Reads a proposed value and keeps it within its limits. `ok: false` means refused, with the reason. */
    decode: (raw: string) => KnobDecode;
    hint: string;
}

const KNOBS: Record<string, KnobDef> = {
    responseEffort: {
        label: 'thinking effort',
        read: () => JSON.stringify(getHarnessSettings().responseEffort),
        decode: raw => {
            let value: unknown;
            try { value = JSON.parse(raw); } catch { return { ok: false, refusal: 'responseEffort must be the JSON string "fast" or "quality"' }; }
            if (value !== 'fast' && value !== 'quality') return { ok: false, refusal: 'responseEffort accepts only "fast" or "quality"' };
            return {
                stored: JSON.stringify(value),
                apply: () => { saveHarnessSettings({ responseEffort: value }); },
                ok: true,
            };
        },
        hint: '"quality" runs the built-in role→effort schedule; "fast" drops every reasoning task one tier. Speed, not capability.',
    },
};

/** ── The deny list (defense in depth + an honest refusal message) ───────── */

const BLOCKED_KNOB_REASONS: Record<string, string> = {
    equityUsd: 'account equity is the trader\'s',
    riskPercent: 'position risk is the trader\'s',
    defaultLeverage: 'leverage is the trader\'s',
    minEdgeR: 'the edge floor is a risk gate',
    guardPreset: 'the session guard is a risk gate',
    guardDailyLossPct: 'the daily loss limit is a risk gate',
    guardMaxTradesPerDay: 'the trade cap is a risk gate',
    guardPostLossCooldownMin: 'the post-loss cooldown is a risk gate',
    outcomeSettlement: 'how outcomes are recorded is the trader\'s',
    sensitiveMemoryEnabled: 'the sensitive-memory privacy switch is the trader\'s',
    deskToolsEnabled: 'whether the desk may call live tools at all is the trader\'s',
    selfModificationMode: 'self-modification cannot be enabled by self-modification',
};

const modeRank: Record<SelfModMode, number> = { off: 0, config: 1 };

export const getSelfModMode = (): SelfModMode => getHarnessSettings().selfModificationMode;

/** Only for the trader, from Settings; no tool reaches it. Switching it off also undoes the model's changes. */
export const setSelfModMode = async (mode: SelfModMode, username = getActiveUsername()): Promise<SelfModMode> => {
    saveHarnessSettings({ selfModificationMode: mode });
    if (mode === 'off') {
        // `promoted` too: it is still the model's text.
        const live = liveSelfChanges().filter(r => r.actor === 'agent');
        for (const row of live) {
            const res = await revertSelfChange(row.id, 'owner', {
                username,
                note: 'reverted: the trader turned self-modification off',
            });
            if (!res.ok) console.warn(`[SelfMod] "${row.id}" survived the switch-off: ${res.error}`);
        }
    }
    return getSelfModMode();
};

export interface SelfModActorOptions {
    actor?: SelfChangeActor;
    username?: string;
    /** Set by the unattended/detached seats: they may read the ledger and
     *  never write it. */
    readOnly?: boolean;
}

const requireMode = (need: SelfModMode, opts: SelfModActorOptions): string | null => {
    const mode = getSelfModMode();
    if (modeRank[mode] >= modeRank[need]) return null;
    if (opts.readOnly) {
        return 'self-modification is read-only on this seat: a detached or restricted run may audit changes, never make one.';
    }
    return `self-modification is "${mode}"; the trader turns it on in Settings → Analysis.`;
};

const newestRowAt = (target: string): SelfChange | null =>
    listSelfChanges().find(r => r.target === target) ?? null;

/** Checked first, so that someone without permission learns nothing about the value. */
const permissionCheck = (need: SelfModMode, opts: SelfModActorOptions): string | null => {
    const modeError = requireMode(need, opts);
    if (modeError) return modeError;
    if (opts.readOnly) {
        return 'self-modification is read-only on this seat: a detached or restricted run may audit changes, never make one.';
    }
    return null;
};

/** Checked last, so that a wrong value gets the real reason and not "too soon". */
const churnCheck = (target: string): string | null => {
    // Only changes that are still open count.
    const pending = listSelfChanges().filter(r => r.status === 'active' || r.status === 'shadow');
    if (pending.length >= MAX_LIVE_SELF_CHANGES) {
        return `refused: ${pending.length} self-changes are already in force or in shadow (the ceiling is ${MAX_LIVE_SELF_CHANGES}). Revert one with revert_self_change before proposing another.`;
    }
    const last = newestRowAt(target);
    if (last && last.actor !== 'owner') {
        const since = Date.now() - Date.parse(last.updatedAt);
        if (since < SELF_CHANGE_COOLDOWN_MS) {
            return `refused: "${target}" was changed ${(since / 3600_000).toFixed(1)}h ago. A target rests for ${SELF_CHANGE_COOLDOWN_MS / 3600_000}h before it changes again — flipping a knob to chase a result is the drift these rails exist to stop.`;
        }
    }
    return null;
};

const record = async (
    partial: Omit<SelfChange, 'schemaVersion' | 'id' | 'version' | 'createdAt' | 'updatedAt'>,
    opts: SelfModActorOptions,
): Promise<SelfChange> => {
    const now = nowIso();
    const row = SelfChangeSchema.parse({
        schemaVersion: 1,
        ...partial,
        id: newId(partial.tier, partial.target),
        version: 1,
        createdAt: now,
        updatedAt: now,
    });
    await writeSelfChange(row, opts.username || getActiveUsername());
    return row;
};

/**
 * Change a behavior knob. Applies now, reverts itself at
 * `SELF_CHANGE_WINDOW_MS`.
 */
export const proposeKnobChange = async (
    key: string,
    valueJson: string,
    reason: string,
    opts: SelfModActorOptions = {},
): Promise<SelfModResult> => {
    if (!reason || !reason.trim()) return { ok: false, error: 'a self-change must say why' };
    if (BLOCKED_KNOB_REASONS[key]) return { ok: false, error: `"${key}" is blocked: ${BLOCKED_KNOB_REASONS[key]}.` };
    const knob = KNOBS[key];
    if (!knob) {
        const names = Object.keys(KNOBS).join(', ');
        return { ok: false, error: `knob "${key}" is not open to self-modification. Open knobs: ${names}. A prompt override is a different call (kind:"prompt").` };
    }
    const target = `knob:${key}`;
    const permission = permissionCheck('config', opts);
    if (permission) return { ok: false, error: permission };
    const decoded = knob.decode(valueJson);
    if (!decoded.ok) return { ok: false, error: `${target} rejected: ${decoded.refusal}` };
    const before = knob.read();
    if (before === decoded.stored) return { ok: false, error: `${target} is already ${decoded.stored} — nothing changed, so nothing was ledgered.` };
    const churn = churnCheck(target);
    if (churn) return { ok: false, error: churn };
    try {
        decoded.apply(opts.username || getActiveUsername());
    } catch (err) {
        return { ok: false, error: `${target} could not be applied: ${err instanceof Error ? err.message : String(err)}` };
    }
    const row = await record({
        tier: 'config',
        target,
        before,
        after: decoded.stored,
        reason: reason.trim().slice(0, 600),
        status: 'active',
        actor: opts.actor || 'agent',
        expiresAt: new Date(Date.now() + SELF_CHANGE_WINDOW_MS).toISOString(),
    }, opts);
    return { ok: true, change: row, note: `reverts automatically in ${SELF_CHANGE_WINDOW_MS / 3600_000}h unless the trader keeps it` };
};

/** The one undo path. Owner rows are not the agent's to revert. */
/**
 * A prompt the model proposes. It applies at once and doesn't end by itself. The text from before is kept, for
 * `revertSelfChange`.
 */
export const proposePromptChange = async (
    promptId: string,
    text: string,
    reason: string,
    opts: SelfModActorOptions = {},
): Promise<SelfModResult> => {
    if (!reason || !reason.trim()) return { ok: false, error: 'a self-change must say why' };
    const known = PROMPT_REGISTRY.find(p => p.id === promptId);
    if (!known) {
        const names = PROMPT_REGISTRY.map(p => p.id).join(', ');
        return { ok: false, error: `prompt "${promptId}" is not a registered prompt. Registered ids: ${names}.` };
    }
    const target = `prompt:${promptId}`;
    const permission = permissionCheck('config', opts);
    if (permission) return { ok: false, error: permission };
    const before = known.fallback ?? '';
    const warnings = validatePromptOverride(text);
    const churn = churnCheck(target);
    if (churn) return { ok: false, error: churn };
    try {
        await savePromptOverride(promptId, text, opts.username || getActiveUsername());
    } catch (err) {
        return { ok: false, error: `${target} could not be applied: ${err instanceof Error ? err.message : String(err)}` };
    }
    const row = await record({
        tier: 'config',
        target,
        before,
        after: text.trim().slice(0, 200) || '(cleared override)',
        reason: `${reason.trim().slice(0, 500)}${warnings.length ? ` [advisory: ${warnings.join('; ').slice(0, 90)}]` : ''}`,
        status: 'active',
        actor: opts.actor || 'agent',
    }, opts);
    return {
        ok: true,
        change: row,
        note: `No auto-revert on a prompt: the previous text is in the ledger, and revert_self_change (or the trader's Reset) restores it.${warnings.length ? ` Advisory warnings: ${warnings.join('; ')}` : ''}`,
    };
};

export const revertSelfChange = async (
    id: string,
    by: SelfChangeActor = 'owner',
    opts: { username?: string; note?: string } = {},
): Promise<SelfModResult> => {
    const row = getSelfChange(id);
    if (!row) return { ok: false, error: `no self-change "${id}". list_self_changes prints every row.` };
    // A promoted change can only be undone by the trader.
    const revertible = row.status === 'active' || row.status === 'shadow'
        || (row.status === 'promoted' && by !== 'agent');
    if (!revertible) {
        return { ok: false, error: `"${id}" is ${row.status}; there is nothing to revert.` };
    }
    if (by === 'agent' && row.actor === 'owner') {
        return { ok: false, error: `"${id}" was made by the trader, not the agent — only the trader can revert it.` };
    }
    const username = opts.username || getActiveUsername();
    if (row.target.startsWith('knob:')) {
        const key = row.target.slice('knob:'.length);
        const knob = KNOBS[key];
        if (!knob) return { ok: false, error: `"${id}" names knob "${key}", which is no longer a known knob — it cannot be restored automatically.` };
        const restored = knob.decode(row.before);
        if (!restored.ok) return { ok: false, error: `"${id}" could not be reverted: the stored previous value is invalid (${restored.refusal}).` };
        restored.apply(username);
    } else if (row.target.startsWith('prompt:')) {
        await resetPromptOverride(row.target.slice('prompt:'.length), username);
    } else {
        return { ok: false, error: `"${id}" targets "${row.target}", which this service does not own.` };
    }
    const updated = await patchSelfChange(row.id, {
        status: 'reverted',
        evidence: opts.note ?? (by === 'owner'
            ? 'reverted by the trader'
            : by === 'agent' ? "reverted at the agent's request" : 'reverted by the harness rail'),
    }, username);
    if (!updated) return { ok: false, error: `"${id}" was undone in effect but its ledger row vanished — the audit trail is broken and needs a look.` };
    return { ok: true, change: updated };
};

/** Config-tier expiry: a window that closed reverts the knob it moved. */
export const expireSelfChanges = async (
    now = Date.now(),
    opts: { username?: string } = {},
): Promise<SelfChange[]> => {
    const due = listSelfChanges().filter(r =>
        r.status === 'active' && r.tier === 'config' && typeof r.expiresAt === 'string' && Date.parse(r.expiresAt) <= now);
    const done: SelfChange[] = [];
    for (const row of due) {
        const res = await revertSelfChange(row.id, 'system', {
            username: opts.username,
            note: `auto-reverted: the ${SELF_CHANGE_WINDOW_MS / 3600_000}h self-change window closed`,
        });
        if (res.ok) done.push(res.change);
        else console.warn(`[SelfMod] window closed on "${row.id}" but it did not revert: ${res.error}`);
    }
    return done;
};

export const openKnobNames = (): string[] => Object.keys(KNOBS);

export const knobHint = (key: string): string | undefined => KNOBS[key]?.hint;

/** Is this setting off limits? For other places that write settings. */
export const isBlockedKnob = (key: keyof HarnessSettings | string): boolean =>
    Object.prototype.hasOwnProperty.call(BLOCKED_KNOB_REASONS, key);
