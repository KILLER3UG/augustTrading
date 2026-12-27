/**
 * A model may propose to switch live data or the desk tools on or off, but only the trader does it, on a card. Off
 * takes one tap, on takes two. There is one open proposal per setting; a new one replaces it.
 */

import { getHarnessSettings } from '../../utils/harnessSettings';
import { getActiveUsername } from '../../utils/activeUser';
import { harnessTurn } from '../../utils/harnessMarks';
import { createProposalLifecycle } from './proposalStoreFactory';
import { getUserProfile } from '../infrastructure/dbService';

export type AiSettingTarget = 'hybridIntelligence' | 'deskToolsEnabled';

export const AI_SETTING_TARGETS: readonly AiSettingTarget[] = ['hybridIntelligence', 'deskToolsEnabled'];

export interface AiSettingProposal {
    id: string;
    target: AiSettingTarget;
    /** Why, in the agent's words. Printed on the card. */
    reason: string;
    /** The value when it was proposed; the card shows it as "before". */
    currentValue: boolean;
    proposedValue: boolean;
    /** OFF is a tighten (one tap); ON is a loosen (arm → confirm). */
    direction: 'tighten' | 'loosen';
    createdAt: string;
}

export type AiSettingChangeState = 'confirmed' | 'dismissed';

export type AiSettingCheck =
    | { ok: true; proposal: AiSettingProposal }
    | { ok: false; refused: string };

const isAiSettingTarget = (v: unknown): v is AiSettingTarget =>
    typeof v === 'string' && (AI_SETTING_TARGETS as readonly string[]).includes(v);

// Whether live data is on. The app keeps this in the profile, not in the harness settings, and passes on every change.
// Before the first one, the profile is read. Never guess "off".

let hybridMirror: boolean | undefined;

export const setHybridIntelligenceMirror = (value: boolean): void => { hybridMirror = value; };

export const getHybridIntelligenceMirror = (): boolean | undefined => hybridMirror;

export const currentHybridIntelligenceEnabled = async (): Promise<boolean> => {
    if (typeof hybridMirror === 'boolean') return hybridMirror;
    try {
        const username = getActiveUsername();
        if (username) {
            const profile = await getUserProfile(username);
            const flag = (profile?.settings as { isHybridIntelligenceEnabled?: boolean } | undefined)?.isHybridIntelligenceEnabled;
            if (typeof flag === 'boolean') return flag;
        }
    } catch { /* no profile store in this context — fall back to OFF */ }
    return false;
};

/** Same 60s window the risk and strategy cards use. */
export const AI_SETTING_REVERT_WINDOW_MS = 60_000;

const MAX_PROPOSALS = 200;
/** Open proposals by setting, decisions by the id of the proposal. */
const lifecycle = createProposalLifecycle<
    AiSettingTarget,
    AiSettingProposal,
    { previousValue: boolean; target: AiSettingTarget }
>(MAX_PROPOSALS, proposal => proposal.target, AI_SETTING_REVERT_WINDOW_MS);

/** The one classifier — the card's tap count and the model receipt read it. */
export const classifyAiSettingChange = (
    proposed: boolean,
    current: boolean,
): 'tighten' | 'loosen' | 'same' => {
    if (proposed === current) return 'same';
    // Disabling a capability removes what the desk may do; enabling it grants.
    return proposed ? 'loosen' : 'tighten';
};

/** Pure validation. Exported for the contract check; no state is touched. */
export const checkAiSettingProposal = (input: {
    target: unknown;
    value: unknown;
    reason: unknown;
    currentValue: unknown;
}): AiSettingCheck => {
    const target = input?.target;
    if (!isAiSettingTarget(target)) return { ok: false, refused: 'an AI setting change needs a known target' };
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) return { ok: false, refused: 'an AI setting change needs a reason the trader can read' };
    if (typeof input.value !== 'boolean') return { ok: false, refused: `${target} must be a boolean (ON or OFF)` };
    if (typeof input.currentValue !== 'boolean') {
        return { ok: false, refused: `${target} needs a boolean current value` };
    }
    const direction = classifyAiSettingChange(input.value, input.currentValue);
    if (direction === 'same') {
        return { ok: false, refused: `${target} is already ${input.currentValue ? 'ON' : 'OFF'} — a proposal must change it` };
    }
    return {
        ok: true,
        proposal: {
            id: `ai-setting-${target}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            target,
            reason,
            currentValue: input.currentValue,
            proposedValue: input.value,
            direction,
            createdAt: new Date().toISOString(),
        },
    };
};

/**
 * Notes a proposal; it replaces an open one for the same setting. Without `currentValue`, the desk tools are read from
 * the settings, and live data counts as off.
 */
export const proposeAiSettingChange = (input: {
    target: unknown;
    value: unknown;
    reason: unknown;
    currentValue?: boolean;
}): AiSettingCheck => {
    const target = (input ?? {}).target;
    if (!isAiSettingTarget(target)) return { ok: false, refused: 'an AI setting change needs a known target' };
    const currentValue: boolean = input.currentValue ?? (
        target === 'deskToolsEnabled' ? getHarnessSettings().deskToolsEnabled : false
    );
    const checked = checkAiSettingProposal({
        target,
        value: input?.value,
        reason: input?.reason,
        currentValue,
    });
    if (!checked.ok) return checked;
    lifecycle.stage(target, checked.proposal);
    return checked;
};

export const pendingAiSettingChange = (target: AiSettingTarget): AiSettingProposal | undefined => lifecycle.pending(target);

export const aiSettingChangeStateOf = (proposalId: string): AiSettingChangeState | undefined => lifecycle.state(proposalId);

/** `expectedId` is the id of the tapped card. An older card's tap must do nothing. */
export const confirmAiSettingChange = (target: AiSettingTarget, expectedId?: string): AiSettingProposal | undefined =>
    lifecycle.confirm(target, expectedId);

export const dismissAiSettingChange = (target: AiSettingTarget, expectedId?: string): boolean =>
    lifecycle.dismiss(target, expectedId);

// Undo

export const markAiSettingRevertWindow = (
    proposalId: string,
    previousValue: boolean,
    nowMs = Date.now(),
    target?: AiSettingTarget,
): void => {
    lifecycle.openRevert(proposalId, {
        previousValue,
        target: target ?? 'deskToolsEnabled',
    }, nowMs);
};

export const aiSettingRevertOf = (
    proposalId: string,
    nowMs = Date.now(),
): { previousValue: boolean; msLeft: number } | undefined => {
    const w = lifecycle.revertOf(proposalId, nowMs);
    return w ? { previousValue: w.previousValue, msLeft: w.msLeft } : undefined;
};

export const clearAiSettingRevertWindow = (proposalId: string): void => { lifecycle.clearRevert(proposalId); };

/** The newest change that can still be undone, for a button in Settings. */
export const latestAiSettingRevert = (nowMs = Date.now()): {
    proposalId: string;
    target: AiSettingTarget;
    previousValue: boolean;
    msLeft: number;
} | undefined => {
    const best = lifecycle.latestRevert(nowMs);
    return best
        ? { proposalId: best.id, target: best.target, previousValue: best.previousValue, msLeft: best.msLeft }
        : undefined;
};

/** After a reload: brings back an open card that was stored with its message. */
export const seedAiSettingChangeForHydration = (
    proposal: AiSettingProposal,
    decidedState?: AiSettingChangeState,
): void => lifecycle.seedForHydration(proposal, decidedState);

export const __clearAiSettingChangesForTests = (): void => {
    lifecycle.clear();
    hybridMirror = undefined;
};

// Notes to the model

export const formatAiSettingAppliedForModel = (p: AiSettingProposal): string => harnessTurn(
    `[AI SETTING APPLIED — the app, not the trader] The trader CONFIRMED your proposal:`
    + ` ${p.target} ${p.currentValue ? 'ON' : 'OFF'} -> ${p.proposedValue ? 'ON' : 'OFF'} (${p.direction}).`
    + ` The new setting is in force now and every seat reads it.`
    + ` Do not propose another change to the same setting without a new reason; a revert is the trader's call, not yours.`,
);

export const formatAiSettingRevertedForModel = (p: AiSettingProposal): string => harnessTurn(
    `[AI SETTING REVERTED — the app, not the trader] The trader reverted your confirmed change:`
    + ` ${p.target} is back at ${p.currentValue ? 'ON' : 'OFF'} (from ${p.proposedValue ? 'ON' : 'OFF'}).`
    + ` Reason with the restored setting; do not re-propose the same change without something new.`,
);
